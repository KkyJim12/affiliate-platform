# Automatic upgrade savings with the existing distributor

`UpgradeReserve.sol` version 2 adds automatic savings without replacing the
version-5 distributor. Its constructor permanently binds the existing distributor
and payment token. Existing levels, qualification, held commissions, approvals,
completion proofs and purchase history remain in that distributor.

## Member flow

The connected-wallet referral panel shows automatic locking, the next level's
locked balance and collection progress. There is no amount field or manual
deposit button. New purchases include required approvals for the separate
reserve and the existing distributor, then continue to the purchase in the same
flow. Existing members can select **Enable automatic locking and upgrades** to
grant or renew those approvals in their wallet.
These finite approvals cover the remaining upgrade prices and transfer no funds
on their own. Existing allowances that are large enough are reused; tokens
requiring a zero-first approval are supported. Rebirths also consume the
distributor allowance, so members may eventually need to renew approval.

Set server-only `NUXT_EVM_WS_RPC_URL` to a `ws://` or `wss://` RPC endpoint on the
same chain as `NUXT_EVM_RPC_URL` to enable event-driven collection. The listener
checks the chain ID before subscribing to the distributor's `SharePaid` and
`HeldCommissionReleased` events. A non-redirected third-row matrix payout or a
held-commission release immediately wakes the worker. New-block notifications
advance receipt confirmations and collection settlement. The amount remains the
next level's price divided by eight; this is upgrade savings, separate from the
distributor's platform fee.

The listener reconnects with backoff, detects silent connections and catches up
through the durable queue after every connection. Duplicate notifications do not
authorize duplicate collections. Events only trigger work: confirmed HTTP
receipts, released allocations, the existing signer and relayer nonce lock still
authorize each collection. An event arriving during a pass queues another pass.

While the application server is running, the worker also checks every **2 seconds**
to recover missed events and work without WebSocket configuration. Passes do not
overlap, and queued collections become eligible to retry after 2 seconds.
Confirmation time still depends on the network and confirmation policy.
The reserve panel also refreshes every 2 seconds; collection continues when the
member leaves the page or closes the browser.

For each confirmed, eligible third-row matrix commission, the worker collects
**the next level's price divided by eight** from the recipient's approved wallet
and locks it in the reserve for that member and target level. Level 2 costs
20 USDT: each last-row payment saves 20 / 8 = 2.50 USDT, and eight save 20 USDT.
Level 3 costs 40 USDT, so each qualifying level-2 payment saves 5 USDT.
The cap is the target's full price; owned targets and level-15 commissions do
not collect savings. Other matrix rows, unilevel shares and platform fees are
unchanged. The token is always the distributor's existing payment token, such
as USDT0 on Polygon or tUSDT in local tests, never a substituted token.

The main contract continues paying commissions into member wallets first.
Collection then runs as a separate relayed transaction and requires sufficient
wallet funds and reserve allowance. It cannot intercept the payout or prevent
the member from revoking approval or spending wallet funds before collection.
Once collected, funds cannot be withdrawn before the target level is owned.
The relayer pays collection gas. Two-paid-direct-referral qualification still
applies: held commissions are queued only after release, not collected early.

After bracket completion, the existing worker settles rebirth from the member's
wallet first. For the next-level job, it uses that target level's reserve if
available. Version 2 waits until the full next-level price is locked rather than
debiting a wallet shortfall. Version-1 reserves retain partial funding support. The
reserve debits the saved balance, transfers it to the original member and calls
the original distributor's `autoUpgrade`, all in one transaction. The distributor
validates the authority's quote and consumes its existing completion proof. A
failed upgrade reverts the reserve debit and transfer too.

The reserve has no administrator, owner withdrawal or mutable payment destination.
Deposits cannot be freely withdrawn before buying the target level. If a member
buys that level another way, they can refund their unused target-level savings
to the same wallet. There are no upgrade deposits for level 16. Savings cannot
be reassigned to another wallet, level or distributor.

## Production enablement

The existing distributor must already report `distributionVersion() == 5`.
A version-3 distributor cannot accept this reserve's signed purchase format.
This workflow keeps the main contract, token and all existing on-chain state
unchanged. It never deploys or replaces a distributor.

An already-deployed version-1 reserve cannot acquire automatic collection from
a source update. Deploy a new version-2 reserve. Resolve pending transactions
and old reserve deposits before switching the configured reserve address;
deposits do not migrate automatically. The deployment command refuses a switch
while the previous reserve still has member deposits. Old v1 artifacts and
verification records remain intact. The UI shows a clear update message for v1.

1. Keep `NUXT_REFERRAL_CONTRACT_ADDRESS` and `NUXT_EVM_TOKEN_ADDRESS` unchanged.
   Back up the database and retain the distributor's original deployment records.
2. Test against a disposable chain/database using `npm run test:reserve`,
   `npm run test:db`, `npm run typecheck` and the normal application checks.
   After `npm run build`, `npm run test:reserve:app` exercises rejected approvals,
   fourteen actual paid referrals, eight automatic collections, reload recovery,
   the paid rebirth and a reserve-funded upgrade through the browser.
   `npm run test:reserve:mainnet:app` runs the same flow against a disposable
   chain-137 simulation using the canonical USDT0 address, never the live network.
3. Set a funded `REFERRAL_DEPLOYER_PRIVATE_KEY` and review the maximum deployment
   cost in `RESERVE_MAX_DEPLOYMENT_COST_POL` (default 1 POL). For Polygon mainnet,
   use `.env.mainnet` with chain ID 137 and the existing canonical token.
4. Prepare and review the public plan without broadcasting:

   ```sh
   npm run contracts:mainnet:reserve:deploy
   ```

   If a previous reserve is configured, add
   `-- --previous-reserve <CURRENT_RESERVE_ADDRESS>` to preview its replacement.
   Keep that exact option when adding `--broadcast` after reviewing the plan.

5. After reviewing the plan, deploy only the reserve:

   ```sh
   npm run contracts:mainnet:reserve:deploy -- --broadcast
   npm run contracts:mainnet:reserve:verify -- --dry-run
   npm run contracts:mainnet:reserve:verify
   ```

   For Amoy, use `contracts:reserve:deploy` and `contracts:reserve:verify` with
   `.env`. Deployment persists signed bytes before broadcast. Repeat the same
   command after a timeout; it reuses the same transaction. Do not delete the
   progress file to force another deployment.

6. The deployment updates only `NUXT_REFERRAL_RESERVE_ADDRESS` in the selected
   local environment file. Apply migrations `0027_upgrade_reserve_actions.sql`
   through `0029_required_program_approvals.sql`
   with the appropriate database command, rebuild and restart the production
   app with that same reserve address. Hosted deployments must receive the
   setting in their runtime environment. Existing contracts are not paused.
7. Verify `reserveVersion() == 2`, `distributor()` and `paymentToken()`. Enable
   approvals with a test member and verify a 2.50-USDT last-row collection, its
   displayed locked balance and automatic upgrade reconciliation.

The reserve setting is optional. Leaving it empty preserves wallet-funded upgrades
and hides the savings panel. Disabling it after deposits exist does not return
those funds: restore the same setting to resume automatic funding, or interact
with the contract directly. The refund condition still requires owning the level.

Artifacts, public source-verification inputs, constructor arguments and protected
deployment progress are stored separately at
`.data/contracts/upgrade-reserve/<chain ID>-<distributor address>/v2/`. They do not
overwrite the existing distributor's deployment artifacts.

Automatic transactions continue using the persisted relayer outbox. Each purchase
payload snapshots the reserve address and funding amount so pending receipts can
be recovered even after the optional runtime address is removed. Receipt checks
verify both the reserve funding event and the original distributor's complete
purchase distribution. Deposits/refunds use the existing connected-wallet action
history, confirmation policy and browser hash recovery. The legacy deposit API
remains available for existing signed actions, but the new UI creates no manual
deposits.

## Collection authorization and recovery

The worker derives jobs from confirmed `referral_chain_allocations` at direct
depth 3 with a released member entitlement. Only source receipts at or after
the reserve's `deployedAt` block qualify; older payouts are not retrospectively
charged. An EIP-712 `Collection` proof binds purchase ID, member, source level,
the distributor configuration nonce and expiry to this reserve and chain.
The distributor's existing quote authority attests the paid recipient/source
level, just as it already attests tree placement. This is a trusted attestation,
not on-chain verification of historical event logs.

The reserve also checks that the source purchase completed on the distributor,
the member is commission-qualified, the distributor is unpaused, the signature
matches its current quote signer, and the purchase has not been collected before.
It determines the eighth and cap itself. A failed transfer rolls back the
collection marker and savings. Current ownership prevents collecting for a
level already owned on chain; the worker also checks legacy database ownership.

`referral_reserve_collections` is a durable queue/outbox. Signed bytes and proof
are committed before broadcast and replayed unchanged while unresolved. Confirmed
reverts retry with a new proof after the cooldown. Collections, qualification
releases and automatic purchases share the relayer nonce lock across replicas.
An upgrade waits for its queued last-row collections rather than spending wallet
funds ahead of them. Disabling the runtime reserve does not discard an already
signed collection; pending operations retain their original addresses for recovery.
