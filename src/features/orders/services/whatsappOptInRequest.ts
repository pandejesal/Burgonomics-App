import { fail, ok, type ApiResult } from "@/core/network/http";
import { httpClient } from "@/core/network/httpClient";

/**
 * POST /orders/whatsappOptIn — lazy chunk (loaded only when the customer
 * toggles WhatsApp order updates, never on the boot path). The server stamps
 * `whatsappOptInAt` and syncs the account consent state in one transaction;
 * success is reported ONLY on a confirmed 2xx body.
 */
export async function requestWhatsappOptIn(
  base: string,
  orderId: string,
  optIn: boolean,
): Promise<ApiResult<{ optIn: boolean }>> {
  const msg = "We couldn't save your WhatsApp preference. Please try again.";
  try {
    const response = await httpClient.post<{
      success?: unknown;
      whatsappOptIn?: unknown;
      optIn?: unknown;
    }>(
      `${base}/orders/whatsappOptIn`,
      { orderId, optIn },
      { timeoutMs: 15_000, retry: { attempts: 1, backoffMs: 400 } },
    );
    const body = response?.data;
    if (body?.success !== true || (body.whatsappOptIn ?? body.optIn) !== optIn) {
      return fail("WRITE_FAILED", msg, true);
    }
    return ok({ optIn });
  } catch (err: unknown) {
    const transport = err as {
      status?: number;
      code?: string;
      response?: { data?: { code?: string } };
    } | null;
    const { logger } = await import("@/core/logging/logger");
    logger.warn("ordersService.whatsapp_optin_persist_failed", {
      id: orderId,
      status: transport?.status,
      message: err instanceof Error ? err.message : String(err),
    });
    const status = transport?.status;
    return fail(
      transport?.response?.data?.code ?? transport?.code ?? "WRITE_FAILED",
      msg,
      status === undefined || status >= 500 || status === 408 || status === 429,
    );
  }
}
