import { assertSameOrigin, requireUser, rateLimit } from "../../../utils/auth";
import { parseRequestKey } from "../../../utils/wallet";
import { connectedAddress, prepareExternalOperation } from "../../../utils/external-wallet";
import { requireChainClient } from "../../../utils/referral-chain";
import { prepareReserveCall } from "../../../lib/upgrade-reserve";

export default defineEventHandler(async event => {
  assertSameOrigin(event);
  const user = await requireUser(event);
  await rateLimit(event, `reserve-prepare:${user.id}`, 30);
  const body = await readBody(event);
  if (body?.action !== "deposit" && body?.action !== "refund") throw createError({ statusCode: 400, statusMessage: "Choose deposit or refund." });
  const key = parseRequestKey(body?.requestKey);
  const kind = body.action === "deposit" ? "reserve_deposit" : "reserve_refund";
  try {
    const operation = await prepareExternalOperation(user.id, key, kind, body);
    // Resume the persisted intent, never substitute a new level or amount under
    // an existing request key. Completed actions have no calls to sign again.
    if (operation.status !== "awaiting_signature") return { operation, approvals: [] };
    const { reserveInterface } = await import("../../../lib/upgrade-reserve");
    const decoded = reserveInterface.parseTransaction({ data: operation.call.data })!;
    const plan = await prepareReserveCall(requireChainClient(), await connectedAddress(user.id), kind, Number(decoded.args.level), operation.amount);
    if (plan.call.to !== operation.call.to || plan.call.data !== operation.call.data) throw new Error("Reserve intent no longer matches its configuration.");
    return { operation, approvals: plan.approvals.map(call => ({ ...call, from: operation.call.from, chainId: operation.call.chainId, value: "0" })) };
  } catch (error) {
    if (error && typeof error === "object" && "statusCode" in error) throw error;
    throw createError({ statusCode: 400, statusMessage: "Check the reserve level, amount, balance and wallet approvals, then try again." });
  }
});
