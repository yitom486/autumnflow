import { useCallback, useEffect, useState } from "react";

type Outcome = "started" | "queued" | "steered" | "restored" | "unconfirmed" | "unavailable";

export interface SteerReceipt {
  conversationId: number;
  requestId: string;
  text: string;
  status: "pending" | Outcome;
  expiresAt: number;
  error?: string;
}

/** Short-lived RPC feedback only. Confirmed messages come from the transcript. */
export function useSteerReceipts(conversationId: number | null) {
  const [receipts, setReceipts] = useState<SteerReceipt[]>([]);
  const nextExpiry = Math.min(...receipts.map((item) => item.expiresAt));
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(
      () => {
        setReceipts((items) => items.filter((item) => item.expiresAt > Date.now()));
      },
      Math.max(0, nextExpiry - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [nextExpiry]);

  const beginSteer = useCallback(
    (requestId: string, text: string) => {
      if (conversationId == null) return;
      const pending: SteerReceipt = { conversationId, requestId, text, status: "pending", expiresAt: Infinity };
      setReceipts((items) => [
        pending,
        ...items.filter((item) => item.conversationId !== conversationId || item.requestId !== requestId),
      ]);
      return (status: Outcome, error?: unknown) => {
        const settled = {
          ...pending,
          status,
          error: error instanceof Error ? error.message : error ? String(error) : undefined,
          expiresAt: Date.now() + 8000,
        };
        setReceipts((items) => items.map((item) => (item === pending ? settled : item)));
      };
    },
    [conversationId],
  );

  return { beginSteer, steerReceipts: receipts.filter((item) => item.conversationId === conversationId) };
}
