<script setup lang="ts">
import type { UpgradeReserveStatus } from "#shared/upgrade-reserve";
import type { ExternalOperation, WalletCall } from "#shared/connected-wallet";
import type { ReferralProgram } from "#shared/referral";
const props = defineProps<{ program: ReferralProgram | null }>();
const { t } = useLoopI18n();
const network = usePolygonNetwork();
const { user } = useAccount();
const { matches, assertConnected, send, failureMessage } = useConnectedWallet();
const { submit, recover } = useWalletTransactions();
const { refreshBalances } = useEvmWallet();
const status = ref<UpgradeReserveStatus | null>(null), operations = ref<ExternalOperation[]>([]);
const busy = ref(false), error = ref(""), notice = ref(""), amount = ref("");
const selected = ref(String(Math.max(2, props.program?.nextLevel ?? 2)));
const selectedReserve = computed(() => status.value?.levels.find(row => row.level === Number(selected.value)));
const pending = computed(() => operations.value.find(row => row.status === "pending" || row.status === "awaiting_signature"));
const options = computed(() => status.value?.levels.filter(row => row.level > (props.program?.currentLevel ?? 0)).map(row => ({ value: String(row.level), label: t('reserve.level', { level: row.level }) })) ?? []);
const installment = computed(() => selectedReserve.value ? Math.max(0, Math.min(Number(selectedReserve.value.price) / 8, Number(selectedReserve.value.price) - Number(selectedReserve.value.amount))).toFixed(6).replace(/\.?0+$/, "") : "0");
watch(options, rows => { if (rows.length && !rows.some(row => row.value === selected.value)) selected.value = rows[0]!.value; });
let timer: ReturnType<typeof setInterval> | undefined;
let refreshing = false;
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  const accountId = user.value?.id;
  try {
    await recover();
    const result = await $fetch<UpgradeReserveStatus>("/api/referrals/reserve");
    if (user.value?.id !== accountId) return;
    status.value = result;
    if (result.configured) {
      const history = await $fetch<ExternalOperation[]>("/api/wallet/connected/operations");
      if (user.value?.id === accountId) operations.value = history.filter(row => row.kind === 'reserve_deposit' || row.kind === 'reserve_refund');
    }
  } catch (failure) { if (user.value?.id === accountId) error.value = failureMessage(failure); }
  finally { refreshing = false; }
}
async function act(action: "deposit" | "refund", level: number, existing?: ExternalOperation) {
  if (busy.value) return;
  busy.value = true; error.value = ""; notice.value = "";
  try {
    await assertConnected();
    const prepared = await $fetch<{ operation: ExternalOperation; approvals: WalletCall[] }>("/api/referrals/reserve/prepare", {
      method: "POST", body: { action, level, amount: existing?.amount ?? amount.value, requestKey: existing?.requestKey ?? crypto.randomUUID() },
    });
    if (prepared.operation.status === "awaiting_signature") {
      for (const call of prepared.approvals) { const tx = await send(call); await tx.wait(); }
      await submit(prepared.operation.id, "operation", prepared.operation.call);
      notice.value = t('reserve.submitted'); amount.value = "";
    }
    await refresh(); void refreshBalances(true);
  } catch (failure) { error.value = failureMessage(failure); await refresh(); }
  finally { busy.value = false; }
}
async function approve() {
  busy.value = true; error.value = ""; notice.value = "";
  try {
    await assertConnected();
    const result = await $fetch<{ calls: WalletCall[] }>("/api/referrals/reserve/approval", { method: "POST", body: { level: Number(selected.value) } });
    for (const call of result.calls) { const tx = await send(call); await tx.wait(); }
    notice.value = t('reserve.approved');
  } catch (failure) { error.value = failureMessage(failure); }
  finally { busy.value = false; }
}
function resume(item: ExternalOperation) {
  // The server restores the level and amount from the saved intent.
  void act(item.kind === 'reserve_refund' ? 'refund' : 'deposit', Number(selected.value), item);
}
async function dismiss() {
  if (!pending.value || busy.value) return;
  busy.value = true; error.value = "";
  try { await $fetch("/api/referrals/reserve/cancel", { method: "POST", body: { id: pending.value.id } }); await refresh(); }
  catch (failure) { error.value = failureMessage(failure); }
  finally { busy.value = false; }
}
onMounted(() => { void refresh(); timer = setInterval(() => { if (!busy.value) void refresh(); }, 15_000); });
onBeforeUnmount(() => clearInterval(timer));
</script>

<template>
  <section v-if="status?.configured" class="upgrade-reserve" data-testid="upgrade-reserve">
    <h3>{{ t('reserve.title') }}</h3>
    <p>{{ t('reserve.hint') }}</p>
    <p>{{ t('reserve.lockHint') }}</p>
    <a :href="`${network.explorerUrl}/address/${status.address}`" target="_blank" rel="noopener noreferrer">{{ t('reserve.viewContract') }}</a>
    <div v-if="options.length" class="reserve-form">
      <label for="reserve-level">{{ t('reserve.target') }}</label>
      <AppDropdown id="reserve-level" v-model="selected" :options="options" :label="t('reserve.target')" :disabled="busy || !!pending" />
      <p v-if="selectedReserve" data-testid="reserve-balance">{{ t('reserve.balance', { amount: selectedReserve.amount, price: selectedReserve.price, symbol: status.symbol }) }}</p>
      <label for="reserve-amount">{{ t('reserve.amount') }}</label>
      <input id="reserve-amount" v-model="amount" class="auth-input" inputmode="decimal" :disabled="busy || !!pending" autocomplete="off" />
      <button class="text-action" :disabled="busy || !!pending || Number(installment) <= 0" @click="amount = installment">{{ t('reserve.installment', { amount: installment, symbol: status.symbol }) }}</button>
      <button class="button button-orange" :disabled="busy || !matches || !amount || !!pending" @click="act('deposit', Number(selected))">{{ t('reserve.deposit') }}</button>
      <p>{{ t('reserve.approvalHint') }}</p>
      <button class="text-action" :disabled="busy || !matches" @click="approve">{{ t('reserve.approve') }}</button>
    </div>
    <div v-for="row in status.levels.filter(item => Number(item.amount) > 0)" :key="row.level" class="reserve-row">
      <span>{{ t('reserve.level', { level: row.level }) }} · {{ row.amount }} {{ status.symbol }}</span>
      <button v-if="row.refundable" class="text-action" :disabled="busy || !matches || !!pending" @click="act('refund', row.level)">{{ t('reserve.refund') }}</button>
    </div>
    <div v-if="pending" role="status">
      <p>{{ t(`connected.${pending.status}`) }}</p>
      <button v-if="pending.status === 'awaiting_signature'" class="text-action" :disabled="busy || !matches" @click="resume(pending)">{{ t('reserve.resume') }}</button>
      <template v-if="pending.status === 'awaiting_signature'">
        <button class="text-action" :disabled="busy" @click="dismiss">{{ t('reserve.dismiss') }}</button>
        <p>{{ t('reserve.dismissHint') }}</p>
      </template>
      <a v-if="pending.transactionHash" :href="`${network.explorerUrl}/tx/${pending.transactionHash}`" target="_blank" rel="noopener noreferrer">{{ t('onchain.viewTransaction') }}</a>
    </div>
    <p v-if="busy" role="status">{{ t('connected.checkWallet') }}</p>
    <p v-if="notice" role="status">{{ notice }}</p>
    <p v-if="error" class="auth-error" role="alert">{{ error }}</p>
    <button class="text-action" :disabled="busy" @click="refresh">{{ t('evmWallet.refresh') }}</button>
  </section>
</template>

<style scoped>
.upgrade-reserve { display: grid; gap: 12px; margin-top: 22px; padding-top: 20px; border-top: 1px solid var(--border); min-width: 0; }
.upgrade-reserve h3 { color: var(--text-primary); font-size: 16px; }
.upgrade-reserve p { font-size: 13px; line-height: 1.6; }
.upgrade-reserve a { color: var(--gold-text); font-size: 12px; text-decoration: underline; }
.reserve-form { display: grid; gap: 10px; }
.reserve-form label { font-size: 13px; }
.reserve-row { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 10px; font-size: 13px; }
</style>
