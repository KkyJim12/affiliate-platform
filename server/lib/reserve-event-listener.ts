import { Interface, getAddress } from "ethers";
import { referralContractAbi } from "../../shared/referral-contract.ts";

const events = new Interface(referralContractAbi);
const payoutTopics = [events.getEvent("SharePaid")!.topicHash, events.getEvent("HeldCommissionReleased")!.topicHash];

export interface ReserveEventListenerConfig {
  url: string;
  chainId: number;
  distributorAddress: string;
}

/** Notifications only wake reconciliation. HTTP receipts and the durable outbox
 * remain the authority for confirmation, eligibility, amounts and nonce safety. */
export function startReserveEventListener(config: ReserveEventListenerConfig, onActivity: () => void) {
  const url = new URL(config.url);
  if (!["ws:", "wss:"].includes(url.protocol) || url.hash) throw new Error("Invalid reserve WebSocket RPC URL.");
  const address = getAddress(config.distributorAddress);
  let socket: WebSocket | undefined;
  let stopped = false;
  let retryDelay = 1_000;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let nextId = 0;
  let connectedAt = 0;
  let ready = false;
  const pending = new Map<number, { method: string; sentAt: number }>();
  const subscriptions = new Map<string, "logs" | "newHeads">();

  function request(method: string, params: unknown[] = []) {
    const id = ++nextId;
    pending.set(id, { method, sentAt: Date.now() });
    socket!.send(JSON.stringify({ jsonrpc: "2.0", id, method: method.startsWith("subscribe:") ? "eth_subscribe" : method, params }));
  }

  function scheduleReconnect() {
    reconnect = setTimeout(connect, retryDelay);
    reconnect.unref();
    retryDelay = Math.min(30_000, retryDelay * 2);
  }

  function disconnect(current: WebSocket) {
    if (socket !== current || stopped) return;
    socket = undefined;
    ready = false;
    pending.clear();
    subscriptions.clear();
    current.onopen = current.onmessage = current.onerror = current.onclose = null;
    try { current.close(); } catch { /* The transport may already be closed. */ }
    scheduleReconnect();
  }

  function connect() {
    if (stopped) return;
    reconnect = undefined;
    let current: WebSocket;
    try { current = new WebSocket(config.url); }
    catch { scheduleReconnect(); return; }
    socket = current;
    connectedAt = Date.now();
    current.onopen = () => {
      if (socket !== current || stopped) return;
      try { request("eth_chainId"); } catch { disconnect(current); }
    };
    current.onerror = current.onclose = () => disconnect(current);
    current.onmessage = message => {
      if (socket !== current || stopped) return;
      try {
        const payload = JSON.parse(String(message.data));
        if (typeof payload.id === "number" && pending.has(payload.id)) {
          const { method } = pending.get(payload.id)!;
          pending.delete(payload.id);
          if (payload.error) { disconnect(current); return; }
          if (method === "eth_chainId") {
            if (BigInt(payload.result) !== BigInt(config.chainId)) { disconnect(current); return; }
            request("subscribe:logs", ["logs", { address, topics: [payoutTopics] }]);
            // Later heads advance receipt finality and settle collection receipts.
            request("subscribe:newHeads", ["newHeads"]);
          } else if (method.startsWith("subscribe:")) {
            if (typeof payload.result !== "string" || subscriptions.has(payload.result)) { disconnect(current); return; }
            subscriptions.set(payload.result, method === "subscribe:logs" ? "logs" : "newHeads");
            if (subscriptions.size === 2) {
              ready = true;
              retryDelay = 1_000;
              onActivity(); // Catch up payments missed during startup/disconnection.
            }
          }
          return;
        }
        if (!ready || payload.method !== "eth_subscription") return;
        const kind = subscriptions.get(payload.params?.subscription);
        if (kind === "newHeads") { onActivity(); return; }
        const log = payload.params?.result;
        if (kind !== "logs" || !log || log.removed || getAddress(log.address) !== address) return;
        const event = events.parseLog(log);
        if (event?.name === "HeldCommissionReleased" && event.args.amount > 0n
          || event?.name === "SharePaid" && event.args.kind === 0n && event.args.depth === 3n
            && !event.args.redirected && event.args.amount > 0n) onActivity();
      } catch { /* Ignore malformed notifications; they never authorize a transfer. */ }
    };
  }

  // Detect dead connections, including sockets which never open or acknowledge
  // subscriptions. eth_blockNumber also keeps quiet connections active.
  const watchdog = setInterval(() => {
    const current = socket;
    if (!current || stopped) return;
    if (!ready && Date.now() - connectedAt >= 30_000
      || [...pending.values()].some(item => Date.now() - item.sentAt >= 30_000)) {
      disconnect(current);
      return;
    }
    if (ready && pending.size === 0) {
      try { request("eth_blockNumber"); } catch { disconnect(current); }
    }
  }, 15_000);
  watchdog.unref();
  connect();

  return () => {
    stopped = true;
    clearInterval(watchdog);
    if (reconnect) clearTimeout(reconnect);
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      try { socket.close(); } catch { /* Already closed. */ }
      socket = undefined;
    }
    pending.clear();
    subscriptions.clear();
  };
}
