/**
 * AuthRepository — single entry point for the UI/state layer into auth
 * behaviour. Wraps the transport (`authService`) so screens and stores
 * never touch the transport directly.
 *
 * Backend integration: swap the injected `service` with a real
 * `httpClient`-backed implementation. The public surface (method names,
 * argument shapes, `ApiResult` returns) must stay unchanged so no UI
 * code needs to move.
 */
import {
  authService,
  type AuthService,
  type AuthSessionRef,
} from "@/features/auth/services/authService";
import { DEFAULT_DELIVERY_METHOD } from "@/features/auth/utils/validators";
import type { AuthFlowId } from "@/features/auth/utils/authErrors";
import type { ApiResult } from "@/core/network/http";

export class AuthRepository {
  constructor(private readonly service: AuthService = authService) {}

  requestOtp(
    phone: string,
    deliveryMethod: "whatsapp" | "sms" = DEFAULT_DELIVERY_METHOD,
    otpToken?: string,
    flow?: AuthFlowId,
  ) {
    // Callers that do not name a flow keep the launch login default. A caller
    // with its own mounted reCAPTCHA host (the checkout sheet) passes it so the
    // service never looks for a container that screen does not render.
    return flow
      ? this.service.requestOtp(phone, deliveryMethod, otpToken, flow)
      : this.service.requestOtp(phone, deliveryMethod, otpToken);
  }

  verifyOtp(otpToken: string, code: string, flow?: AuthFlowId) {
    return this.service.verifyOtp(otpToken, code, flow);
  }

  refresh(refreshToken: string) {
    return this.service.refresh(refreshToken);
  }

  logout(refreshToken: string | null): Promise<ApiResult<null>> {
    return this.service.logout(refreshToken);
  }

  /**
   * Drops any in-flight OTP challenge on the transport.
   *
   * Optional on the seam so injected/fake services without challenge state
   * still satisfy the repository contract.
   */
  cancelChallenge(): void {
    this.service.cancelChallenge?.();
  }

  /**
   * Signs out only the session a cancelled verify created. Optional on the
   * seam so injected services without session state still satisfy it.
   */
  discardConfirmedSession(ref: AuthSessionRef): Promise<void> {
    return this.service.discardConfirmedSession?.(ref) ?? Promise.resolve();
  }
}

export const authRepository = new AuthRepository();
