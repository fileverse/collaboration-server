import { createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import { config } from "../config";

export const collaboratorClient = createPublicClient({
  chain: sepolia,
  transport: http(config.rpcURL, { timeout: 5000, retryCount: 1 }),
});
