"use client";

import { x402Client, x402HTTPClient } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { useState } from "react";
import type { CheckoutButtonProps } from "@/lib/payments/checkout";

/**
 * AgentCash's checkout button (the checkout sheet, components/checkout-host.tsx,
 * draws it when AgentCash is on): pay for a plan in USDC from the browser's
 * wallet (MetaMask, Coinbase Wallet, Rabby, … anything that puts an EIP-1193
 * provider on `window.ethereum`).
 *
 * It asks `POST /api/agent/checkout` for the price (an x402 402 challenge),
 * has the wallet sign a USDC transfer authorisation for exactly that (EIP-3009:
 * the buyer pays no gas), and sends the request again with it. The server
 * settles the transfer and only then records the purchase
 * (integrations/agentcash/checkout-routes.ts).
 */

interface Eip1193Provider {
	request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

const CHECKOUT_PATH = "/api/agent/checkout";

function walletProvider(): Eip1193Provider | null {
	const eth = (window as unknown as { ethereum?: Eip1193Provider }).ethereum;
	return eth && typeof eth.request === "function" ? eth : null;
}

/** Pure: the EIP-712 domain type for the fields a domain actually has, which eth_signTypedData_v4 wants listed. */
export function eip712DomainType(domain: Record<string, unknown>): { name: string; type: string }[] {
	const fields: [string, string][] = [
		["name", "string"],
		["version", "string"],
		["chainId", "uint256"],
		["verifyingContract", "address"],
		["salt", "bytes32"],
	];
	return fields.filter(([key]) => domain[key] !== undefined).map(([name, type]) => ({ name, type }));
}

/** Pure: JSON for eth_signTypedData_v4 (bigints as decimal strings). */
export function typedDataJson(typed: {
	domain: Record<string, unknown>;
	types: Record<string, unknown>;
	primaryType: string;
	message: Record<string, unknown>;
}): string {
	const types = { EIP712Domain: eip712DomainType(typed.domain), ...typed.types };
	return JSON.stringify({ ...typed, types }, (_key, value) => (typeof value === "bigint" ? value.toString() : value));
}

/** Pure: the hex chain id (`0x2105`) of an x402 network name (`eip155:8453`), or null for a non-EVM one. */
export function evmChainHex(network: string | null | undefined): string | null {
	const m = /^eip155:(\d+)$/.exec(network ?? "");
	return m ? `0x${Number(m[1]).toString(16)}` : null;
}

async function postCheckout(productId: string, headers: Record<string, string> = {}): Promise<Response> {
	return fetch(CHECKOUT_PATH, {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify({ productId }),
	});
}

async function errorText(res: Response, fallback: string): Promise<string> {
	const body = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
	return body?.error || body?.message || fallback;
}

export function AgentCashCheckout({ productId, mode, onApproved, onError, onSignedOut }: CheckoutButtonProps) {
	const [state, setState] = useState<"idle" | "connecting" | "signing" | "settling">("idle");
	const hasWallet = typeof window !== "undefined" && walletProvider() !== null;

	const pay = async () => {
		const eth = walletProvider();
		if (!eth) {
			onError("No browser wallet found. Install one (MetaMask, Coinbase Wallet) with USDC on Base.");
			return;
		}
		try {
			setState("connecting");
			const accounts = (await eth.request({ method: "eth_requestAccounts" })) as string[];
			const address = accounts?.[0] as `0x${string}` | undefined;
			if (!address) throw new Error("The wallet shared no account.");

			const challenge = await postCheckout(productId);
			if (challenge.status === 401) {
				onSignedOut();
				setState("idle");
				return;
			}
			if (challenge.status !== 402) {
				throw new Error(await errorText(challenge, `Checkout could not start (${challenge.status}).`));
			}

			const client = new x402Client();
			registerExactEvmScheme(client, {
				signer: {
					address,
					signTypedData: async (typed) =>
						(await eth.request({ method: "eth_signTypedData_v4", params: [address, typedDataJson(typed)] })) as `0x${string}`,
				},
			});
			const http = new x402HTTPClient(client);
			const required = http.getPaymentRequiredResponse(
				(name) => challenge.headers.get(name),
				await challenge.json().catch(() => undefined),
			);
			const chain = evmChainHex(required.accepts.find((a) => evmChainHex(a.network))?.network);
			if (chain) {
				await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: chain }] });
			}

			setState("signing");
			const payload = await http.createPaymentPayload(required);
			setState("settling");
			const paid = await postCheckout(productId, http.encodePaymentSignatureHeader(payload));
			if (paid.status === 401) {
				onSignedOut();
				setState("idle");
				return;
			}
			if (!paid.ok) throw new Error(await errorText(paid, `The payment did not go through (${paid.status}).`));
			setState("idle");
			onApproved({});
		} catch (err) {
			setState("idle");
			const message = err instanceof Error ? err.message : String(err);
			onError(/user (rejected|denied)/i.test(message) ? "Payment cancelled in the wallet." : message);
		}
	};

	const busy = state !== "idle";
	return (
		<div className="pt-2 text-center" data-agentcash-checkout={productId}>
			<button
				type="button"
				onClick={() => void pay()}
				disabled={busy}
				className="w-full rounded-xl bg-agentcash px-5 py-3 text-2 font-bold text-white hover:bg-agentcash-hover disabled:opacity-60"
			>
				{state === "connecting"
					? "Connecting your wallet…"
					: state === "signing"
						? "Confirm in your wallet…"
						: state === "settling"
							? "Confirming your payment…"
							: "Pay with USDC"}
			</button>
			<p className="mt-2 text-1 text-gray-11">
				{mode === "prepaid"
					? "USDC on Base from your wallet. Pays for one month; it does not renew. Pay again to add a month."
					: "USDC on Base from your wallet, paid once."}
				{hasWallet ? null : " No browser wallet found yet."}
			</p>
		</div>
	);
}
