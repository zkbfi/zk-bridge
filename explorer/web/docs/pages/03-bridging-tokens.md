---
title: "Bridging tokens"
summary: "Send tokens or the native coin to the other chain, to your own wallet or any address you choose, and know what arrives."
audience: [user]
chains: all
verified_release: 0.1.0
---

# Bridging tokens

Send tokens or the native coin to the other chain, to your own wallet or any address you choose, and know what arrives.

## Native tokens and bridged copies

A token is native on the chain where it was created. USDC on Ethereum, for example, is native on Ethereum.

When you bridge a native token, the bridge locks it in the token mediator, the contract that handles tokens. The other chain then mints a bridged copy for the recipient. When you bridge the copy back, the bridge burns it, and the mediator unlocks the native token on its home chain. The supply of each copy always matches what the mediator holds.

A copy takes the name of the native token, then " from " and the home chain, such as Wrapped Ether from Ethereum. Its symbol adds the prefix "z", such as zWETH. On the Bridge screen, what arrives shows with the same icon as what you send, with a small badge of the destination chain, and the line under it names the copy: "arrives as zUSDC on PulseChain".

## Choosing the token

The token starts as the gas token of the chain you send from: ETH out of Ethereum, PLS out of PulseChain. A link that names a token opens with that token. Tap the token beside the amount to open the token list.

- The tabs filter by chain: the first tab shows all chains, the others one chain each.
- Each list shows your tokens: those you hold, or have bridged with zkb.fi before. Each row shows the token's price and your balance.
- Search finds every token the bridge knows, on both chains. Picking a token on the other chain swaps the direction for you.
- Paste a token address to bridge a token nobody has bridged yet.

## Tokens to take care with

Two kinds of token get a warning on the Bridge button. You can read it and still go ahead.

- **First time this token is bridged · keep the amount low.** Nobody has bridged this token with zkb.fi before. The first transfer also creates its copy on the other chain, and costs more gas to deliver. A small first amount limits what is at risk.
- **Already bridged by the Omnibridge · wraps twice.** The token is itself a copy that came over the Omnibridge. Bridging it with zkb.fi wraps it a second time: you pay gas twice, and it only turns back into the original by undoing both bridges in order. In the token list such a token carries a bridge icon. Its tooltip explains this and links to the original token.

## Bridging the native coin

The native coin is ETH on Ethereum and PLS on PulseChain. It appears in the token list where the pair supports it. The bridge wraps the coin into a token that stands for it one to one, sends that, and on the other side the coin is paid out again. It is one transaction and needs no allowance.

MAX on the native coin leaves enough for the gas of sending it.

A transfer of the native coin carries no fee for a bot, so anyone can deliver it for free, you included. The page Fees explained covers this.

## The destination

The **To** row above the Bridge button says where the tokens go.

| The lock | The destination | Its tooltip |
|---|---|---|
| Locked (the default) | Your connected wallet. It follows your wallet when you switch accounts. | Sends to your connected wallet |
| Unlocked | The address you type in the row, whatever wallet is connected. | Sends to the address you type, whatever wallet is connected |

Tap the lock to switch. When it is unlocked, the row itself becomes the address field. The page checks the address as you type:

- it must be 0x followed by 40 hex characters;
- it must not be the zero address, where nothing sent can be spent;
- if it has capital letters, they must match the address's checksum. Type it in lower case if you are unsure where it came from.

The Bridge button stays grey, reading "Check the destination", until the address passes. Once it does, a line under the row reads "Not your wallet. Check the address." whenever it differs from your wallet, and the review marks it "(not your wallet)". Locking the row again drops the typed address.

The same address on the other chain may belong to someone else, or to nobody. This matters most for a contract wallet: check that it exists on the destination chain. Test with a small amount first.

## A link that fills in the form

A link to the Bridge screen can carry the direction, the token and the amount; these are filled in quietly. When a link also fills in anything that changes where the tokens go or what you pay, such as the destination, the fee settings, the relay router, the call gas or a call, the screen names those fields in a warning. The review names them again. Check them before you confirm.

## Advanced: a call after delivery

The delivery menu (tap the fee) has an **Advanced** part.

- **Call after delivery.** A contract on the destination chain that the delivery router calls once it has paid the recipient, and the call data to send it. The call comes from a small contract of the router that holds nothing, not from the router itself, so the target sees that contract as the caller. It sends no coin. It runs only after the payment succeeded, and a call that fails does not undo the delivery: the recipient keeps the tokens.
- **Call gas.** The exact gas the call gets, as a whole number. It has no default: enter it when you name a call. The callback gas that the transfer carries is worked out from it (the call gas plus the router's own work) and shown beside it, read only. A plain transfer has no gas number at all.

A call costs gas, so a gas-based fee rises with it. The control names the call, its gas and the router, for example "A bot delivers it on PulseChain · fee 0.39%, then calls 0x12…ab with 200,000 gas".

## The allowance

A token contract lets the mediator take your tokens only after you approve it. This approval is the allowance. When your allowance is lower than the amount, the app asks for an approval first, then sends the transfer. Both transactions show in full before your wallet opens. The app asks only for the amount you send.

## What arrives

What arrives is the amount less the fee. The Bridge screen shows it under the delivery control, in the token and in dollars, before you sign. When the fee is still being worked out, it says "estimating".

When a route step holds up new sends or deliveries (deposits closed on a bridge, a deposit gate that can be sealed, or a light client within 12 h of stranding), the Bridge screen shows one line under the button that says which, with a link to the Route section of Explore, where you can carry the step out from your wallet.

## Large transfers and the daily limit

A large transfer can arrive in parts. This protects the bridge against a forged release. Waiting in the line does not lose you any money: the queued part is paid when the daily limit allows. But if the token refuses the payout when its turn comes, that part is parked. It leaves the line, and it stays owed to the same receiver. Anyone can try it again. The section [When the receiver cannot take the tokens](#when-the-receiver-cannot-take-the-tokens) explains it.

The limit works per token, per day. A token gets its limit after its first relay on the bridge, and the limit changes with its age:

- **Days 0 to 30:** no limit. A large transfer arrives in one step.
- **Days 30 to 90:** each day, the bridge releases up to 25% of the token's base. The base is what the mediator holds on the chain (for a native token), or the copies in circulation (for a copy). Tokens that arrived in the last 7 days do not count in the base yet.
- **After day 90:** the share falls by 1 point every 30 days, from 24% at day 90.
- **From day 510:** the floor of 10% of the base applies, for good.

The window is one day, counted from midnight Coordinated Universal Time (UTC), not a rolling 24 hours. A token's age counts separately on each chain, from its first relay on that chain's mediator. The floor is 10% of the base.

A transfer larger than what the day still allows waits in a first-in-first-out queue on the destination chain. While anything waits in the queue, a new transfer waits behind it, even when the day has room left. The queue is paid window by window, one window per day:

- A plain transfer is paid in parts, as each day allows.
- A transfer with a call (see Advanced: a call after delivery) waits whole. It is paid in one step, when the day has room for all of it.
- Anyone may trigger the payout of the queue. The bridge runner pays the queue on its regular passes as soon as a new day's allowance opens, so you do not need to do anything. Nothing you do can cancel the queued part.

### How to see the allowance and the queue

On the Bridge screen, a line under the amount shows what the destination releases now, what waits in the queue, and when the rest is expected. When part of your balance would wait, **Max** is shown in the warning color, and an **Arrives now** choice appears beside it. **Arrives now** sends only the part that arrives now, and leaves the rest for you to send later.

The **Review** step adds a **Queue** row that says how much waits and for about how long. After you send, a transfer that waits shows a link on its page to the queue page, which lists each token's line and its payouts.

In the terminal, the Bridge review shows the same lines below the steps: what arrives now, what queues, and the queue ahead. Nothing in the terminal blocks the send. You pick.

### How to split a large transfer

Use the planner to see the split before you send. Under the **Bridge** button, choose **Send at once** to send the whole amount now and let the rest wait, or **Split over days** to see one piece for each day:

- **On the web:** the planner lists the pieces, one for each day. Each piece arrives whole. The plan is kept in this browser, and each day the page offers the next piece. You can drop the plan at any time. Pieces that you already sent stay sent.
- **In the terminal:** run `zk-bridge-terminal plan SYMBOL AMOUNT DESTINATION`. For example, `zk-bridge-terminal plan USDC 250 PulseChain` prints the status line, the pieces with their days, and the day the last piece is due. It sends nothing.

The days are lower bounds. Each later day is expected to allow the same share, but the share can change with the token's age, and the base can be smaller than it looks while many tokens arrived in the last 7 days. The rest can then take longer than the figure shown.

## When the receiver cannot take the tokens

A delivery can fail for the receiver. A token can, for example, block an address that is on a deny list, or be paused. Nothing is lost. The message waits:

- **A delivery that the token refuses waits.** The transaction reverts, and the message stays undelivered. Anyone can deliver it again later, for example after the receiver is allowed or the token is unpaused. The bridge runner tries again on its regular passes.
- **A queued part that the token refuses is parked.** It leaves the line and keeps its place. It stays owed to the same receiver. Anyone can try again with the Try again button on the Queues page of Explore. If the token still refuses, the page says so in plain words and nothing is sent.

Parked entries have no priority. A new release is not held back for them, and a receiver that stays refused does not block other transfers.

The tokens are never paid to anyone but the receiver. There is no fallback address and no claim. A release is final only in one rare case: a bridged copy that cannot be minted. A sender cannot name the address that causes it.
