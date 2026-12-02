# Upgrade savings with the existing distributor

`UpgradeReserve.sol` adds optional, member-funded savings without replacing the
version-5 distributor. Its constructor permanently binds the existing distributor
and payment token. Existing levels, qualification, held commissions, approvals,
completion proofs and purchase history remain in that distributor.

## Member flow

In the connected-wallet referral purchase panel, members choose a target level
2–15, approve the reserve to collect an exact deposit and deposit USDT. Each
deposit is locked to that wallet and level. Total savings cannot exceed that
level's full purchase price. The one-eighth shortcut supports eight voluntary
installments: level 2 costs 20 USDT, so each installment is 2.50 USDT.

This is not automatic withholding from the matrix's bottom-row commissions.
The existing distributor continues paying commissions under its original rules.
Funds enter the reserve only when a member signs a deposit. Qualification-held
commissions stay in the existing distributor and cannot fund deposits.

The separate "Approve automatic upgrade" action approves the existing distributor
for up to the selected level's full price. It does not deposit or transfer funds.
Approvals are finite; a rebirth can consume the allowance before an upgrade, so
the member may need to approve again. The UI and deposit preparation API support
connected wallets. Embedded-wallet users may interact with the reserve directly;
the automatic worker supports either wallet mode when configured.

After bracket completion, the existing worker settles rebirth from the member's
wallet first. For the next-level job, it uses that target level's reserve if
available. A partial reserve combines with the wallet's remaining balance. The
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

1. Keep `NUXT_REFERRAL_CONTRACT_ADDRESS` and `NUXT_EVM_TOKEN_ADDRESS` unchanged.
   Back up the database and retain the distributor's original deployment records.
2. Test against a disposable chain/database using `npm run test:reserve`,
   `npm run test:db`, `npm run typecheck` and the normal application checks.
   After `npm run build`, `npm run test:reserve:app` exercises deposits, rejected
   signatures, reload recovery and the automatic worker through the browser.
3. Set a funded `REFERRAL_DEPLOYER_PRIVATE_KEY` and review the maximum deployment
   cost in `RESERVE_MAX_DEPLOYMENT_COST_POL` (default 1 POL). For Polygon mainnet,
   use `.env.mainnet` with chain ID 137 and the existing canonical token.
4. Prepare and review the public plan without broadcasting:

   ```sh
   npm run contracts:mainnet:reserve:deploy
   ```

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
   local environment file. Apply migration `0027_upgrade_reserve_actions.sql`
   with the appropriate database command, rebuild and restart the production
   app with that same reserve address. Hosted deployments must receive the
   setting in their runtime environment. Existing contracts are not paused.
7. Verify the reserve's `distributor()` and `paymentToken()`, then confirm a small
   deposit, displayed balance, target-level approval and receipt reconciliation.

The reserve setting is optional. Leaving it empty preserves wallet-funded upgrades
and hides the savings panel. Disabling it after deposits exist does not return
those funds: restore the same setting to resume automatic funding, or interact
with the contract directly. The refund condition still requires owning the level.

Artifacts, public source-verification inputs, constructor arguments and protected
deployment progress are stored separately at
`.data/contracts/upgrade-reserve/<chain ID>-<distributor address>/`. They do not
overwrite the existing distributor's deployment artifacts.

Automatic transactions continue using the persisted relayer outbox. Each purchase
payload snapshots the reserve address and funding amount so pending receipts can
be recovered even after the optional runtime address is removed. Receipt checks
verify both the reserve funding event and the original distributor's complete
purchase distribution. Deposits/refunds use the existing connected-wallet action
history, confirmation policy and browser hash recovery.
