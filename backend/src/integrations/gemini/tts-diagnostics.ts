// Provider messages can echo scripts or credentials. Only fixed vocabulary
// crosses this boundary, including when Google returns a malformed error body.
const codes = new Set([
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "INVALID_ARGUMENT",
  "NOT_FOUND",
  "RESOURCE_EXHAUSTED",
  "INTERNAL",
  "UNAVAILABLE",
  "DEADLINE_EXCEEDED",
  "FAILED_PRECONDITION",
  "invalid_request",
  "failed_precondition",
  "authentication",
  "payment_required",
  "permission_denied",
  "not_found",
  "model_not_found",
  "rate_limit_exceeded",
  "quota_exceeded",
  "too_many_requests",
  "api_error",
  "service_unavailable",
  "deadline_exceeded",
  "safety",
  "prohibited_content",
  "content_blocked",
]);
const reasons = new Set([
  "API_KEY_INVALID",
  "API_KEY_EXPIRED",
  "API_KEY_SERVICE_BLOCKED",
  "API_KEY_HTTP_REFERRER_BLOCKED",
  "API_KEY_IP_ADDRESS_BLOCKED",
  "API_KEY_ANDROID_APP_BLOCKED",
  "API_KEY_IOS_APP_BLOCKED",
  "API_KEY_BLOCKED",
  "BILLING_DISABLED",
  "CONSUMER_SUSPENDED",
  "SERVICE_DISABLED",
  "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
  "LOCATION_POLICY_VIOLATED",
]);

export type TtsDiagnostic = {
  status: number;
  code?: string;
  reason?: string;
};
export type ReportTtsDiagnostic = (diagnostic: TtsDiagnostic) => void;

export function ttsDiagnostic(status: number, body: string): TtsDiagnostic {
  const result: TtsDiagnostic = { status };
  try {
    const error = JSON.parse(body)?.error;
    if (typeof error?.status === "string" && codes.has(error.status))
      result.code = error.status;
    // Interactions uses error.code; models/voices can use Google RPC status.
    if (typeof error?.code === "string" && codes.has(error.code))
      result.code = error.code;
    // Observed production rejection. Emit a fixed category, never the message.
    if (
      status === 403 &&
      result.code === "permission_denied" &&
      typeof error?.message === "string" &&
      error.message.includes(
        "Your billing account has a payment or verification issue.",
      )
    )
      result.reason = "BILLING_ACCOUNT_ISSUE";
    if (Array.isArray(error?.details)) {
      for (const detail of error.details) {
        if (
          detail?.["@type"] === "type.googleapis.com/google.rpc.ErrorInfo" &&
          typeof detail.reason === "string" &&
          reasons.has(detail.reason)
        ) {
          result.reason ??= detail.reason;
          break;
        }
      }
    }
  } catch {
    // Non-JSON errors still have useful HTTP status evidence.
  }
  return result;
}
