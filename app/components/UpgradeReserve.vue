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
const busy = ref(false), error = ref(""), notice = ref("");
const selectedReserve = computed(() => status.value?.levels.find(row => row.level === props.program?.nextLevel));
const pending = computed(() => operations.value.find(row => row.status === "pending" || row.status === "awaiting_signature"));
const enabled = computed(() => !!status.value?.automation?.collectionApproved && !!status.value?.automation?.upgradeApproved);
const progress = computed(() => selectedReserve.value ? Math.min(100, Number(selectedReserve.value.amount) / Number(selectedReserve.value.price) * 100) : 0);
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
      method: "POST", body: { action, level, amount: existing?.amount, requestKey: existing?.requestKey ?? crypto.randomUUID() },
    });
    if (prepared.operation.status === "awaiting_signature") {
      for (const call of prepared.approvals) { const tx = await send(call); await tx.wait(); }
      await submit(prepared.operation.id, "operation", prepared.operation.call);
      notice.value = t('reserve.submitted');
    }
    await refresh(); void refreshBalances(true);
  } catch (failure) { error.value = failureMessage(failure); await refresh(); }
  finally { busy.value = false; }
}
async function approve() {
  busy.value = true; error.value = ""; notice.value = "";
  try {
    await assertConnected();
    const result = await $fetch<{ calls: WalletCall[] }>("/api/referrals/reserve/approval", { method: "POST", body: { automatic: true } });
    for (const call of result.calls) { const tx = await send(call); await tx.wait(); }
    notice.value = t('reserve.approved');
    await refresh();
  } catch (failure) { error.value = failureMessage(failure); }
  finally { busy.value = false; }
}
function resume(item: ExternalOperation) {
  // The server restores the level and amount from the saved intent.
  void act(item.kind === 'reserve_refund' ? 'refund' : 'deposit', props.program?.nextLevel ?? 2, item);
}
async function dismiss() {
  if (!pending.value || busy.value) return;
  busy.value = true; error.value = "";
  try { await $fetch("/api/referrals/reserve/cancel", { method: "POST", body: { id: pending.value.id } }); await refresh(); }
  catch (failure) { error.value = failureMessage(failure); }
  finally { busy.value = false; }
}
onMounted(() => { void refresh(); timer = setInterval(() => { if (!busy.value) void refresh(); }, 2_000); });
onBeforeUnmount(() => clearInterval(timer));
</script>

<template>
  <section v-if="status?.configured" class="upgrade-reserve" data-testid="upgrade-reserve">
    <h3>{{ t('reserve.title') }}</h3>
    <p>{{ t('reserve.autoHint') }}</p>
    <p v-if="!status.automation?.supported" class="auth-error" role="status">{{ t('reserve.updateRequired') }}</p>
    <template v-else>
      <p class="automation-state" :class="{ enabled }" data-testid="reserve-automation-state">{{ t(enabled ? 'reserve.enabled' : 'reserve.approvalRequired') }}</p>
      <div v-if="selectedReserve" class="reserve-progress" data-testid="reserve-progress">
        <strong>{{ t('reserve.level', { level: selectedReserve.level }) }}</strong>
        <p data-testid="reserve-balance">{{ t('reserve.balance', { amount: selectedReserve.amount, price: selectedReserve.price, symbol: status.symbol }) }}</p>
        <div class="progress-track" role="progressbar" :aria-valuenow="progress" aria-valuemin="0" aria-valuemax="100" :aria-label="t('reserve.title')"><span :style="{ width: `${progress}%` }" /></div>
        <p>{{ t('reserve.autoInstallment', { amount: status.automation.installment, symbol: status.symbol }) }}</p>
      </div>
      <p>{{ t('reserve.autoLockHint') }}</p>
      <p v-if="status.automation.queued || status.automation.pending" data-testid="reserve-collection-queue">{{ t('reserve.collectionQueue', { queued: status.automation.queued, pending: status.automation.pending }) }}</p>
      <template v-if="status.automation.nextLevel && !enabled">
        <p>{{ t('reserve.autoApprovalHint', { amount: status.automation.approvalLimit, symbol: status.symbol }) }}</p>
        <button class="button button-orange" :disabled="busy || !matches || !!pending" @click="approve">{{ t('reserve.enable') }}</button>
      </template>
      <p v-else-if="!status.automation.nextLevel && (props.program?.currentLevel ?? 0) === 0">{{ t('reserve.activateFirst') }}</p>
    </template>
    <a :href="`${network.explorerUrl}/address/${status.address}`" target="_blank" rel="noopener noreferrer">{{ t('reserve.viewContract') }}</a>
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
.automation-state { padding: 10px 12px; border-radius: 10px; background: var(--surface-secondary); }
.automation-state.enabled { color: var(--success, #15806f); }
.reserve-progress { display: grid; gap: 8px; }
.progress-track { height: 8px; overflow: hidden; border-radius: 8px; background: var(--border); }
.progress-track span { display: block; height: 100%; border-radius: inherit; background: var(--gold-text); transition: width .25s; }
.reserve-row { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 10px; font-size: 13px; }
</style>
