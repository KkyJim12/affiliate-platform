export const upgradeReserveAbi = [
  "function reserveVersion() view returns (uint256)",
  "function distributor() view returns (address)",
  "function paymentToken() view returns (address)",
  "function reserved(address,uint8) view returns (uint256)",
  "function totalReserved() view returns (uint256)",
  "function deployedAt() view returns (uint256)",
  "function collected(bytes32) view returns (bool)",
  "function collect((bytes32 purchaseId,address member,uint8 sourceLevel,uint256 configNonce,uint256 deadline) proof,bytes signature)",
  "function deposit(uint8 level,uint256 amount)",
  "function refund(uint8 level)",
  "function fundUpgrade((bytes32 id,address buyer,uint8 level,uint8 previousLevel,bytes32 uplinesHash,address feeRecipient,uint256 configNonce,uint256 deadline,bytes32 matrixCycle,address sponsor,uint256 qualifiedMask,bool sponsorExempt) quote,address[18] uplines,bytes signature)",
  "event Deposited(address indexed member,uint8 indexed level,uint256 amount)",
  "event Refunded(address indexed member,uint8 indexed level,uint256 amount)",
  "event UpgradeFunded(bytes32 indexed id,address indexed member,uint8 indexed level,bytes32 cycle,uint256 amount)",
  "event AutomaticallyLocked(bytes32 indexed purchaseId,address indexed member,uint8 indexed level,uint256 amount)",
] as const;

export const collectionTypes = { Collection: [
  { name: "purchaseId", type: "bytes32" }, { name: "member", type: "address" },
  { name: "sourceLevel", type: "uint8" }, { name: "configNonce", type: "uint256" }, { name: "deadline", type: "uint256" },
] };
export interface ReserveCollectionProof {
  purchaseId: string; member: string; sourceLevel: number; configNonce: string; deadline: number;
}
export interface ReserveCollectionPayload {
  address: string; createdBlock: number; proof: ReserveCollectionProof; signature: string;
}

export interface UpgradeReserveStatus {
  configured: boolean;
  address: string | null;
  symbol: string;
  decimals: number;
  levels: { level: number; amount: string; price: string; refundable: boolean }[];
  automation?: {
    supported: boolean; nextLevel: number | null; installment: string; approvalLimit: string;
    collectionApproved: boolean; upgradeApproved: boolean;
    queued: number; pending: number;
  };
}

